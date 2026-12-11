-- MySQL dump 10.13  Distrib 8.4.13, for Linux (x86_64)
--
-- Host: mysql-s1    Database: cbt_portal
-- ------------------------------------------------------
-- Server version	8.4.13

/*!40101 SET @OLD_CHARACTER_SET_CLIENT=@@CHARACTER_SET_CLIENT */;
/*!40101 SET @OLD_CHARACTER_SET_RESULTS=@@CHARACTER_SET_RESULTS */;
/*!40101 SET @OLD_COLLATION_CONNECTION=@@COLLATION_CONNECTION */;
/*!50503 SET NAMES utf8mb4 */;
/*!40103 SET @OLD_TIME_ZONE=@@TIME_ZONE */;
/*!40103 SET TIME_ZONE='+00:00' */;
/*!40014 SET @OLD_UNIQUE_CHECKS=@@UNIQUE_CHECKS, UNIQUE_CHECKS=0 */;
/*!40014 SET @OLD_FOREIGN_KEY_CHECKS=@@FOREIGN_KEY_CHECKS, FOREIGN_KEY_CHECKS=0 */;
/*!40101 SET @OLD_SQL_MODE=@@SQL_MODE, SQL_MODE='NO_AUTO_VALUE_ON_ZERO' */;
/*!40111 SET @OLD_SQL_NOTES=@@SQL_NOTES, SQL_NOTES=0 */;
SET @MYSQLDUMP_TEMP_LOG_BIN = @@SESSION.SQL_LOG_BIN;
SET @@SESSION.SQL_LOG_BIN= 0;

--
-- GTID state at the beginning of the backup 
--

SET @@GLOBAL.GTID_PURGED=/*!80000 '+'*/ '919a8175-f3be-11f1-8fc2-1e14bf586eb0:1-69';

--
-- Table structure for table `answers`
--

DROP TABLE IF EXISTS `answers`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `answers` (
  `id` int NOT NULL AUTO_INCREMENT,
  `session_id` int NOT NULL,
  `question_id` int NOT NULL,
  `pilihan` char(1) COLLATE utf8mb4_unicode_ci NOT NULL,
  `saved_at` timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_session_question` (`session_id`,`question_id`),
  KEY `question_id` (`question_id`),
  CONSTRAINT `answers_ibfk_1` FOREIGN KEY (`session_id`) REFERENCES `exam_sessions` (`id`),
  CONSTRAINT `answers_ibfk_2` FOREIGN KEY (`question_id`) REFERENCES `questions` (`id`)
) ENGINE=InnoDB AUTO_INCREMENT=22 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Dumping data for table `answers`
--

LOCK TABLES `answers` WRITE;
/*!40000 ALTER TABLE `answers` DISABLE KEYS */;
INSERT INTO `answers` VALUES (1,1,1,'C','2026-12-09 11:11:46.353'),(21,1,2,'B','2026-12-09 11:18:51.277');
/*!40000 ALTER TABLE `answers` ENABLE KEYS */;
UNLOCK TABLES;

--
-- Table structure for table `exam_sessions`
--

DROP TABLE IF EXISTS `exam_sessions`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `exam_sessions` (
  `id` int NOT NULL AUTO_INCREMENT,
  `student_id` int NOT NULL,
  `exam_id` int NOT NULL,
  `started_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `finished_at` datetime DEFAULT NULL,
  `status` enum('ongoing','finished') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'ongoing',
  `score_benar` int DEFAULT NULL,
  `score_total` int DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_student_exam` (`student_id`,`exam_id`),
  KEY `exam_id` (`exam_id`),
  CONSTRAINT `exam_sessions_ibfk_1` FOREIGN KEY (`student_id`) REFERENCES `students` (`id`),
  CONSTRAINT `exam_sessions_ibfk_2` FOREIGN KEY (`exam_id`) REFERENCES `exams` (`id`)
) ENGINE=InnoDB AUTO_INCREMENT=2 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Dumping data for table `exam_sessions`
--

LOCK TABLES `exam_sessions` WRITE;
/*!40000 ALTER TABLE `exam_sessions` DISABLE KEYS */;
INSERT INTO `exam_sessions` VALUES (1,1,1,'2026-12-09 11:11:45',NULL,'ongoing',NULL,NULL);
/*!40000 ALTER TABLE `exam_sessions` ENABLE KEYS */;
UNLOCK TABLES;

--
-- Table structure for table `exams`
--

DROP TABLE IF EXISTS `exams`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `exams` (
  `id` int NOT NULL AUTO_INCREMENT,
  `judul` varchar(150) COLLATE utf8mb4_unicode_ci NOT NULL,
  `durasi_menit` int NOT NULL,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB AUTO_INCREMENT=2 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Dumping data for table `exams`
--

LOCK TABLES `exams` WRITE;
/*!40000 ALTER TABLE `exams` DISABLE KEYS */;
INSERT INTO `exams` VALUES (1,'Ujian Dasar Cloud Computing',30);
/*!40000 ALTER TABLE `exams` ENABLE KEYS */;
UNLOCK TABLES;

--
-- Table structure for table `questions`
--

DROP TABLE IF EXISTS `questions`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `questions` (
  `id` int NOT NULL AUTO_INCREMENT,
  `exam_id` int NOT NULL,
  `teks` text COLLATE utf8mb4_unicode_ci NOT NULL,
  `opsi_a` text COLLATE utf8mb4_unicode_ci NOT NULL,
  `opsi_b` text COLLATE utf8mb4_unicode_ci NOT NULL,
  `opsi_c` text COLLATE utf8mb4_unicode_ci NOT NULL,
  `opsi_d` text COLLATE utf8mb4_unicode_ci NOT NULL,
  `kunci` char(1) COLLATE utf8mb4_unicode_ci NOT NULL,
  PRIMARY KEY (`id`),
  KEY `exam_id` (`exam_id`),
  CONSTRAINT `questions_ibfk_1` FOREIGN KEY (`exam_id`) REFERENCES `exams` (`id`)
) ENGINE=InnoDB AUTO_INCREMENT=11 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Dumping data for table `questions`
--

LOCK TABLES `questions` WRITE;
/*!40000 ALTER TABLE `questions` DISABLE KEYS */;
INSERT INTO `questions` VALUES (1,1,'Model layanan cloud yang menyediakan mesin virtual dan jaringan adalah...','SaaS','PaaS','IaaS','FaaS','C'),(2,1,'Docker Volume digunakan untuk...','Mempercepat build image','Menyimpan data agar persisten','Mengenkripsi container','Menambah RAM','B'),(3,1,'RPO adalah...','Waktu maksimal sistem boleh mati','Jumlah maksimal data yang boleh hilang','Kecepatan jaringan','Jumlah server','B'),(4,1,'RTO adalah...','Waktu maksimal pemulihan sistem','Jumlah user maksimal','Ukuran backup','Frekuensi backup','A'),(5,1,'Backend stateless berarti...','Tidak menyimpan state di memori proses','Tidak memakai database','Tidak bisa di-restart','Hanya satu user','A'),(6,1,'Perintah untuk menjalankan semua service di docker-compose secara background:','docker compose build','docker compose up -d','docker compose down','docker compose logs','B'),(7,1,'Alat load testing berikut yang benar adalah...','k6','Nginx','MySQL','Redis','A'),(8,1,'Mekanisme menyimpan jawaban baru atau memperbarui yang lama tanpa duplikat disebut...','Join','Upsert','Truncate','Index','B'),(9,1,'Utilitas backup logis untuk MySQL adalah...','mysqldump','pg_dump','rsync','tar','A'),(10,1,'Health check endpoint dipakai untuk...','Mengecek apakah layanan sehat','Menghapus data','Mengganti password','Menambah soal','A');
/*!40000 ALTER TABLE `questions` ENABLE KEYS */;
UNLOCK TABLES;

--
-- Table structure for table `sessions`
--

DROP TABLE IF EXISTS `sessions`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `sessions` (
  `session_id` varchar(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
  `expires` int unsigned NOT NULL,
  `data` mediumtext CHARACTER SET utf8mb4 COLLATE utf8mb4_bin,
  PRIMARY KEY (`session_id`),
  KEY `idx_sessions_expires` (`expires`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Dumping data for table `sessions`
--

LOCK TABLES `sessions` WRITE;
/*!40000 ALTER TABLE `sessions` DISABLE KEYS */;
INSERT INTO `sessions` VALUES ('4bd63bfa-0c56-4d56-9cb3-8b7cefb4fdc3',1796843504,'{\"studentId\":1,\"nim\":\"2024001\",\"nama\":\"Siswa Dummy 1\",\"role\":\"student\",\"shard\":\"shard-1\",\"bucket\":33,\"sid\":\"4bd63bfa-0c56-4d56-9cb3-8b7cefb4fdc3\",\"exp\":1796843504714}'),('aead36ca-781d-4f2b-957e-7af9b17064b7',1796843506,'{\"studentId\":22,\"nim\":\"pengawas\",\"nama\":\"Pengawas Ujian\",\"role\":\"pengawas\",\"shard\":\"shard-2\",\"bucket\":31,\"sid\":\"aead36ca-781d-4f2b-957e-7af9b17064b7\",\"exp\":1796843506594}'),('b72dc766-e09d-4a86-af53-0bea348aa1b3',1796843868,'{\"studentId\":1,\"nim\":\"2024001\",\"nama\":\"Siswa Dummy 1\",\"role\":\"student\",\"shard\":\"shard-1\",\"bucket\":33,\"sid\":\"b72dc766-e09d-4a86-af53-0bea348aa1b3\",\"exp\":1796843868281}');
/*!40000 ALTER TABLE `sessions` ENABLE KEYS */;
UNLOCK TABLES;

--
-- Table structure for table `students`
--

DROP TABLE IF EXISTS `students`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `students` (
  `id` int NOT NULL AUTO_INCREMENT,
  `nim` varchar(20) COLLATE utf8mb4_unicode_ci NOT NULL,
  `nama` varchar(100) COLLATE utf8mb4_unicode_ci NOT NULL,
  `role` enum('student','pengawas') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'student',
  `password_hash` varchar(255) COLLATE utf8mb4_unicode_ci NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `nim` (`nim`)
) ENGINE=InnoDB AUTO_INCREMENT=141 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Dumping data for table `students`
--

LOCK TABLES `students` WRITE;
/*!40000 ALTER TABLE `students` DISABLE KEYS */;
INSERT INTO `students` VALUES (1,'2024001','Siswa Dummy 1','student','$2a$06$9j1h9AgX6Jci5ljNmj/a0O0FAWBi/0H55WdsEe1PAB6sLuOkBWsZy'),(11,'2024002','Siswa Dummy 2','student','$2a$06$9j1h9AgX6Jci5ljNmj/a0O0FAWBi/0H55WdsEe1PAB6sLuOkBWsZy');
/*!40000 ALTER TABLE `students` ENABLE KEYS */;
UNLOCK TABLES;

--
-- Dumping routines for database 'cbt_portal'
--
SET @@SESSION.SQL_LOG_BIN = @MYSQLDUMP_TEMP_LOG_BIN;
/*!40103 SET TIME_ZONE=@OLD_TIME_ZONE */;

/*!40101 SET SQL_MODE=@OLD_SQL_MODE */;
/*!40014 SET FOREIGN_KEY_CHECKS=@OLD_FOREIGN_KEY_CHECKS */;
/*!40014 SET UNIQUE_CHECKS=@OLD_UNIQUE_CHECKS */;
/*!40101 SET CHARACTER_SET_CLIENT=@OLD_CHARACTER_SET_CLIENT */;
/*!40101 SET CHARACTER_SET_RESULTS=@OLD_CHARACTER_SET_RESULTS */;
/*!40101 SET COLLATION_CONNECTION=@OLD_COLLATION_CONNECTION */;
/*!40111 SET SQL_NOTES=@OLD_SQL_NOTES */;

-- Dump completed on 2026-12-09 11:25:51
